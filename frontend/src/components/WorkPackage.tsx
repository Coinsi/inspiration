import { useI18n } from "@/lib/i18n";
import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { fetchApi, api, getToken } from "@/lib/api";
import { Button } from "./ui/button";

export function WorkPackage({
  projectId,
  workId,
}: {
  projectId: string;
  workId: string;
}) {
  const { t: uiText } = useI18n();
  const path = `/projects/${projectId}/works/${workId}/engineering`;
  const picker = useRef<HTMLInputElement>(null);
  const resumeId = useRef<string | null>(null);
  const refreshedImports = useRef(new Set<string>());
  const cache = useQueryClient();
  const [message, setMessage] = useState("");
  const jobs = useQuery({
    queryKey: [path, "archive-jobs"],
    queryFn: () =>
      api.get<
        Array<{
          id: string;
          revision: number;
          status: string;
          available: boolean;
          operation: "export" | "import";
          filename: string | null;
          expected_bytes: number;
          uploaded_bytes: number;
          retention_days: number;
          error: string | null;
          progress: {
            phase?: string;
            completed_bytes?: number;
            total_bytes?: number;
          };
        }>
      >(`${path}/archive-jobs`),
    refetchInterval: (query) =>
      query.state.data?.some((job) =>
        ["uploading", "pending", "running"].includes(job.status),
      )
        ? 2000
        : false,
  });
  useEffect(() => {
    const finished =
      jobs.data?.filter(
        (job) =>
          job.operation === "import" &&
          job.status === "succeeded" &&
          !refreshedImports.current.has(job.id),
      ) || [];
    if (finished.length) {
      finished.forEach((job) => refreshedImports.current.add(job.id));
      void cache.invalidateQueries();
    }
  }, [jobs.data, cache]);
  const archive = useMutation({
    mutationFn: () =>
      api.post(`${path}/archive-jobs?request_key=${crypto.randomUUID()}`, {}),
    onSuccess: () => {
      void cache.invalidateQueries({ queryKey: [path, "archive-jobs"] });
      setMessage(uiText("works:theArchivingIsBeingPreparedInTheBackgroundIt"));
    },
  });
  const manageArchive = useMutation({
    mutationFn: ({ id, action }: { id: string; action: "cancel" | "retry" }) =>
      api.post(`${path}/archive-jobs/${id}/${action}`, {}),
    onSuccess: () => {
      void cache.invalidateQueries({ queryKey: [path, "archive-jobs"] });
    },
  });
  const saveArchive = useMutation({
    mutationFn: async (id: string) => {
      const pickerWindow = window as unknown as {
        showSaveFilePicker?: (
          options: unknown,
        ) => Promise<{ createWritable(): Promise<WritableStream<Uint8Array>> }>;
      };
      const handle = pickerWindow.showSaveFilePicker
        ? await pickerWindow.showSaveFilePicker({
            suggestedName: `work-${workId}.inspiration.zip`,
          })
        : null;
      const response = await fetchApi(
        `/api/v1${path}/archive-jobs/${id}/download`,
        {
          headers: { Authorization: `Bearer ${getToken() || ""}` },
        },
      );
      if (!response.ok) {
        const error = await response.json().catch(() => null);
        throw new Error(error?.error?.message || uiText("works:projectArchivingExportFailed"));
      }
      if (handle && response.body) {
        await response.body.pipeTo(await handle.createWritable());
      } else {
        const size = Number(response.headers.get("content-length"));
        if (!size || size > 512 * 1024 * 1024) {
          await response.body?.cancel();
          throw new Error(
            uiText("works:forLargeProjectsUseAChromeOrEdgeBrowser"),
          );
        }
        const url = URL.createObjectURL(await response.blob());
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = `work-${workId}.inspiration.zip`;
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    },
    onSuccess: () =>
      setMessage(
        uiText("works:theCompleteProjectArchiveHasBeenSavedIncludingThe"),
      ),
  });
  const download = useMutation({
    mutationFn: () => api.get<Record<string, unknown>>(`${path}/package`),
    onSuccess: (data) => {
      const url = URL.createObjectURL(
        new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }),
      );
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `work-${workId}.inspiration.json`;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setMessage(
        uiText("works:theProjectStructureHasBeenExportedForTheAdopted"),
      );
    },
  });
  const upload = useMutation({
    mutationFn: async (file: File) => {
      if (file.name.toLowerCase().endsWith(".zip")) {
        const selected = resumeId.current;
        resumeId.current = null;
        type Receipt = {
          id: string;
          uploaded_bytes: number;
          expected_bytes: number;
          filename: string;
        };
        let task: Receipt;
        if (selected) {
          const list = await api.get<Receipt[]>(`${path}/archive-jobs`);
          const found = list.find((job) => job.id === selected);
          if (
            !found ||
            found.expected_bytes !== file.size ||
            found.filename !== file.name
          )
            throw new Error(
              uiText("works:pleaseSelectADifferentOriginalProjectPackageForUpload"),
            );
          task = found;
        } else {
          task = await api.post<Receipt>(
            `${path}/archive-uploads?request_key=${crypto.randomUUID()}&size=${file.size}&filename=${encodeURIComponent(file.name)}`,
            {},
          );
        }
        void cache.invalidateQueries({ queryKey: [path, "archive-jobs"] });
        const send = async (offset: number, end: number) => {
          const response = await fetchApi(
            `/api/v1${path}/archive-uploads/${task.id}?offset=${offset}`,
            {
              method: "PUT",
              headers: {
                Authorization: `Bearer ${getToken() || ""}`,
                "Content-Type": "application/octet-stream",
              },
              body: file.slice(offset, end),
            },
          );
          if (!response.ok) {
            const detail = await response.json().catch(() => null);
            throw new Error(
              detail?.error?.message || uiText("works:uploadInterruptedYouCanReselectTheOriginalFileToContinue"),
            );
          }
          return response.json() as Promise<Receipt>;
        };
        const chunk = 8 * 1024 * 1024;
        if (task.uploaded_bytes)
          await send(0, Math.min(chunk, task.uploaded_bytes));
        while (task.uploaded_bytes < file.size) {
          task = await send(
            task.uploaded_bytes,
            Math.min(file.size, task.uploaded_bytes + chunk),
          );
          setMessage(
            uiText("works:uploadTheProjectPackageValue", { value: Math.floor((task.uploaded_bytes / file.size) * 100) }),
          );
        }
        return api.post(`${path}/archive-uploads/${task.id}/complete`, {});
      }
      if (file.size > 16 * 1024 * 1024)
        throw new Error(uiText("works:theEngineeringDescriptionFileCannotExceed16Mb"));
      let content: unknown;
      try {
        content = JSON.parse(await file.text());
      } catch {
        throw new Error(
          uiText("works:unableToReadTheProjectFilePleaseSelectTheExported"),
        );
      }
      const head = await api.get<{ revision: number }>(path);
      return api.post(`${path}/changes`, {
        request_key: crypto.randomUUID(),
        base_revision: head.revision,
        commands: [{ operation: "package.import", package: content }],
      });
    },
    onSuccess: () => {
      void cache.invalidateQueries();
      setMessage(
        uiText("works:theRestoreRequestHasBeenSubmittedTheProjectPackageWill"),
      );
    },
  });
  return (
    <div className="space-y-3 rounded-xl border p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-medium">{uiText("works:saveAndRestoreProject")}</h3>
          <p className="mt-1 text-xs text-muted-foreground">{uiText("works:theCompleteArchiveIncludesBothTheEditingStructureAnd")}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            disabled={
              archive.isPending || upload.isPending || download.isPending
            }
            onClick={() => archive.mutate()}
          >
            {archive.isPending ? uiText("works:packingAndSaving") : uiText("works:exportCompleteArchive")}
          </Button>
          <Button
            variant="outline"
            disabled={
              download.isPending || upload.isPending || archive.isPending
            }
            onClick={() => download.mutate()}
          >
            {download.isPending ? uiText("works:submitting") : uiText("works:exportProjectReferencePackage")}
          </Button>
          <Button
            variant="outline"
            disabled={
              upload.isPending || download.isPending || archive.isPending
            }
            onClick={() => {
              resumeId.current = null;
              picker.current?.click();
            }}
          >
            {upload.isPending ? uiText("works:checkingAndRestoring") : uiText("works:restoringFromTheProjectPackage")}
          </Button>
        </div>
      </div>
      <input
        ref={picker}
        type="file"
        accept=".json,.zip"
        className="hidden"
        aria-label={uiText("works:selectProjectPackage")}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) upload.mutate(file);
        }}
      />
      {!!jobs.data?.length && (
        <div className="space-y-2 border-t pt-3" aria-label={uiText("works:projectArchiveTask")}>
          {jobs.data.map((job) => (
            <div
              key={job.id}
              className="flex flex-wrap items-center gap-3 text-sm"
            >
              <span>
                {job.operation === "import"
                  ? uiText("works:importValue", { value: job.filename || uiText("works:projectPackage") })
                  : uiText("works:versionRevision", { revision: job.revision })}{" "}
                ·{" "}
                {(
                  {
                    pending: uiText("works:queued"),
                    uploading: upload.isPending ? uiText("works:uploading") : uiText("works:pleaseWaitForTheContinuedUpload"),
                    running: uiText("works:preparingNow"),
                    succeeded:
                      job.operation === "import" ? uiText("works:restoredToCandidate") : uiText("works:downloadable"),
                    failed: uiText("works:failed"),
                    canceled: uiText("works:cancelled"),
                    expired: uiText("works:temporarySaveExpired"),
                    purging: uiText("works:releasingTemporaryStorageSpace"),
                  } as Record<string, string>
                )[job.status] || job.status}
              </span>
              {job.status === "running" && job.progress.total_bytes ? (
                <span className="text-muted-foreground">
                  {job.progress.phase === "packing" ? uiText("works:packaging") : uiText("works:preparingMedia")}{" "}
                  {Math.min(
                    100,
                    Math.floor(
                      ((job.progress.completed_bytes || 0) /
                        job.progress.total_bytes) *
                        100,
                    ),
                  )}
                  %
                </span>
              ) : null}
              {job.error && <span className="text-danger">{job.error}</span>}
              <span className="text-xs text-muted-foreground">{uiText("works:preserveForRetentionDaysDays", { retention_days: job.retention_days })}</span>
              {job.operation === "export" &&
                job.status === "succeeded" &&
                !job.available && (
                  <span className="text-muted-foreground">{uiText("works:theArchiveFileIsUnavailablePleasePrepareItAgain")}</span>
                )}
              {job.status === "succeeded" && job.available && (
                <Button
                  variant="outline"
                  disabled={saveArchive.isPending}
                  onClick={() => saveArchive.mutate(job.id)}
                >{uiText("works:downloadArchive")}</Button>
              )}
              {(["failed", "canceled", "expired"].includes(job.status) ||
                (job.operation === "export" &&
                  job.status === "succeeded" &&
                  !job.available)) && (
                <Button
                  variant="outline"
                  disabled={manageArchive.isPending}
                  onClick={() =>
                    manageArchive.mutate({ id: job.id, action: "retry" })
                  }
                >{uiText("common:retry")}</Button>
              )}
              {job.status === "uploading" && (
                <Button
                  variant="outline"
                  disabled={upload.isPending}
                  onClick={() => {
                    resumeId.current = job.id;
                    picker.current?.click();
                  }}
                >{uiText("works:selectOriginalFileForResending")}</Button>
              )}
              {["uploading", "pending", "running"].includes(job.status) && (
                <Button
                  variant="ghost"
                  disabled={manageArchive.isPending}
                  onClick={() =>
                    manageArchive.mutate({ id: job.id, action: "cancel" })
                  }
                >{uiText("common.cancel")}</Button>
              )}
            </div>
          ))}
        </div>
      )}
      {(download.error ||
        upload.error ||
        archive.error ||
        saveArchive.error ||
        manageArchive.error ||
        jobs.error) && (
        <p role="alert" className="text-sm text-danger">
          {
            (
              download.error ||
              upload.error ||
              archive.error ||
              saveArchive.error ||
              manageArchive.error ||
              jobs.error
            )?.message
          }
        </p>
      )}
      {message && (
        <p role="status" className="text-sm text-muted-foreground">
          {message}
        </p>
      )}
    </div>
  );
}

export { DocumentChangeReview } from "./DocumentChangeReview";
