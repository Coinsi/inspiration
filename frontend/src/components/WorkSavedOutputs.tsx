import { useI18n } from "@/lib/i18n";
import { message as uiText } from "@/lib/localization";
import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { api, blobUrl } from "@/lib/api";
import { MediaVideo } from "./MediaVideo";
import { MediaAudio } from "./MediaAudio";
import { Button } from "./ui/button";
import { DocumentChangeReview } from "./WorkPackage";

export type SavedArtifact = {
  document_ref: { id: string; revision: number };
  generation_id: string;
  blob_hash: string;
  output_type: string;
  executor: string;
};

const documentNames: Record<string, string> = {
  get "image.document"() { return uiText("gen.image"); },
  get "audio.document"() { return uiText("common:audio"); },
  get "composition.document"() { return uiText("works:dynamicComposition"); },
  get "sequence.timeline"() { return uiText("works:editing"); },
  get "sync.document"() { return uiText("works:crossDocumentSynchronizationRules"); },
};

function FixedOutput({
  path,
  projectId,
  identity,
  revision,
  savedArtifact,
}: {
  path: string;
  projectId: string;
  identity: string;
  revision: number;
  savedArtifact?: SavedArtifact;
}) {
  const { t: uiText } = useI18n();
  const detail = useQuery({
    queryKey: ["fixed-work-output", path, identity, revision],
    queryFn: () =>
      api.get<{
        title: string;
        kind: string;
        adapter_available?: boolean;
        artifacts?: {
          id: string;
          blob_hash: string;
          output_type: string;
          executor: string;
        }[];
      }>(`${path}/documents/${identity}/revisions/${revision}`),
  });
  const artifact =
    savedArtifact?.document_ref.id === identity &&
    savedArtifact.document_ref.revision === revision
      ? savedArtifact
      : undefined;
  return (
    <div className="rounded-xl border bg-surface p-4">
      {artifact && (
        <div className="mb-3 overflow-hidden rounded-lg bg-black/10">
          {artifact.output_type === "image" ? (
            <img
              src={blobUrl(projectId, artifact.blob_hash, "display")}
              loading="lazy"
              alt={uiText("works:titleRevisedPreviewUsed", { title: detail.data?.title })}
              className="max-h-64 w-full object-contain"
            />
          ) : artifact.output_type === "video" ? (
            <MediaVideo
              src={blobUrl(projectId, artifact.blob_hash, "playback")}
              poster={blobUrl(projectId, artifact.blob_hash, "thumbnail")}
              label={uiText("works:titleRevisedPreviewUsed", { title: detail.data?.title })}
            />
          ) : (
            <MediaAudio src={blobUrl(projectId, artifact.blob_hash)} />
          )}
        </div>
      )}
      <p className="font-medium">{detail.data?.title || uiText("works:readingTheOutput")}</p>
      <p className="mt-1 text-sm text-muted-foreground">
        {detail.data
          ? documentNames[detail.data.kind] || uiText("works:expandDocumentation")
          : uiText("works:engineeringDocumentation")}{uiText("works:fixedRevisionRevision", { revision })}</p>
      {detail.data?.adapter_available === false && (
        <p className="mt-2 text-xs text-muted-foreground">{uiText("works:extendedContentHasBeenPreservedAndIsNotCurrently")}</p>
      )}
      {detail.error && (
        <p role="alert" className="text-sm text-danger">
          {detail.error.message}
        </p>
      )}
    </div>
  );
}

export function WorkSavedOutputs({
  projectId,
  workId,
  roots,
  artifacts,
}: {
  projectId: string;
  workId: string;
  roots: Record<string, { id: string; revision: number }>;
  artifacts?: Record<string, SavedArtifact>;
}) {
  const { t: uiText } = useI18n();
  const path = `/projects/${projectId}/works/${workId}/engineering`;
  return (
    <section className="space-y-3">
      <h2 className="font-medium">{uiText("works:fixedProjectOutput")}</h2>
      <div className="grid gap-3 sm:grid-cols-2">
        {Object.entries(roots).map(([key, ref]) => (
          <FixedOutput
            key={`${key}/${ref.revision}`}
            path={path}
            projectId={projectId}
            identity={ref.id}
            revision={ref.revision}
            savedArtifact={artifacts?.[key]}
          />
        ))}
      </div>
    </section>
  );
}

export function RestoreWorkVersion({
  projectId,
  workId,
  revision,
}: {
  projectId: string;
  workId: string;
  revision: number;
}) {
  const { t: uiText } = useI18n();
  const [candidate, setCandidate] = useState("");
  const path = `/projects/${projectId}/works/${workId}/engineering`;
  const restore = useMutation({
    mutationFn: async () => {
      const head = await api.get<{ revision: number }>(path);
      return api.post<{ id: string }>(`${path}/changes`, {
        request_key: crypto.randomUUID(),
        base_revision: head.revision,
        commands: [{ operation: "restore", revision }],
      });
    },
    onSuccess: (result) => setCandidate(result.id),
  });
  return (
    <section className="space-y-3 rounded-xl border p-4">
      <p className="text-sm text-muted-foreground">{uiText("works:theFixedVersionAdoptedForTheRestorationOfThe")}</p>
      <Button
        variant="outline"
        disabled={restore.isPending || !!candidate}
        onClick={() => restore.mutate()}
      >
        {restore.isPending ? uiText("works:preparingWorksavedoutputs") : uiText("works:creatingRecoveryCandidatesFromThisVersion")}
      </Button>
      {restore.error && (
        <p role="alert" className="text-danger">
          {restore.error.message}
        </p>
      )}
      {candidate && (
        <DocumentChangeReview
          projectId={projectId}
          workId={workId}
          changeId={candidate}
        />
      )}
    </section>
  );
}
