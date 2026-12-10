
import { StudioSelect } from "@/components/ui/studio-select";
import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import {
  LibraryVersionPicker,
  useLibraryVersion,
} from "@/components/LibraryVersionPicker";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";

export function LibraryReuse({
  projectId,
  folderId,
  onClose,
  onDone,
}: {
  projectId: string;
  folderId?: string | null;
  onClose: () => void;
  onDone: (result: { media_id: string; version_id: string }) => void;
}) {
  const { t: uiText } = useI18n();
  const [sourceProject, setSourceProject] = useState(""),
    [version, setVersion] = useState("");
  const projects = useQuery({
    queryKey: ["library-reuse-projects", projectId],
    queryFn: () =>
      api.get<{ id: string; name: string }[]>(
        `/projects/${projectId}/library/reuse-projects`,
      ),
  });
  const selected = useLibraryVersion(sourceProject, version);
  const reuse = useMutation({
    mutationFn: () =>
      api.post<{ media_id: string; version_id: string }>(
        `/projects/${projectId}/library/reuse`,
        {
          source_project_id: sourceProject,
          source_version_id: version,
          folder_id: folderId,
        },
      ),
    onSuccess: onDone,
  });
  return (
    <Modal
      open
      title={uiText("library:reuseMediaFromAnotherProject")}
      onClose={() => {
        if (!reuse.isPending) onClose();
      }}
      width={620}
    >
      <div className="space-y-4">
        <p className="text-sm leading-6 text-muted-foreground">
          {uiText("library:addAFixedVersionForThisProjectSMembersOriginal")}
        </p>
        {projects.isPending ? (
          <p>{uiText("library:loadingProjects")}</p>
        ) : projects.isError ? (
          <div role="alert">
            <p className="text-sm text-danger">{projects.error.message}</p>
            <Button variant="outline" onClick={() => void projects.refetch()}>
              {uiText("common:retry")}
            </Button>
          </div>
        ) : !projects.data?.length ? (
          <p className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">
            {uiText("library:noOtherEligibleProjectsAssetEditingPermissionIsRequiredIn")}
          </p>
        ) : (
          <label className="block space-y-2 text-xs">
            <span>{uiText("library:sourceProject")}</span>
            <StudioSelect
              aria-label={uiText("library:sourceProject")}
              className="w-full rounded-lg border bg-background p-2 text-sm"
              value={sourceProject}
              disabled={reuse.isPending}
              onValueChange={(selectedValue) => {
                setSourceProject(selectedValue);
                setVersion("");
                reuse.reset();
              }}
            >
              <option value="">
                {uiText("library:chooseSourceProject")}
              </option>
              {projects.data.map((p) => (
                <option value={p.id} key={p.id}>
                  {p.name}
                </option>
              ))}
            </StudioSelect>
          </label>
        )}
        {sourceProject && (
          <LibraryVersionPicker
            mediaType="all"
            key={sourceProject}
            projectId={sourceProject}
            value={version}
            label={uiText("library:versionToReuse")}
            disabled={reuse.isPending}
            onChange={(id) => {
              setVersion(id);
              reuse.reset();
            }}
          />
        )}
        <p className="text-xs leading-6 text-muted-foreground">
          {uiText("library:sourceProvenanceIsRetainedTranscriptsIndexesAndIdentityEvidenceStay")}
        </p>
        {reuse.error && (
          <p role="alert" className="text-sm text-danger">
            {reuse.error.message}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" disabled={reuse.isPending} onClick={onClose}>
            {uiText("common.cancel")}
          </Button>
          <Button
            disabled={
              !sourceProject ||
              !version ||
              selected.isError ||
              selected.data?.status !== "ready" ||
              reuse.isPending
            }
            onClick={() => reuse.mutate()}
          >
            {reuse.isPending
              ? uiText("library:adding")
              : uiText("library:addToThisProject")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
