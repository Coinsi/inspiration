import { useI18n } from "@/lib/i18n";

import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { Button } from "./ui/button";
import { SelectField } from "./ui/select-field";
import { DocumentChangeReview } from "./WorkPackage";

export function NewWorkDocument({
  projectId,
  workId,
}: {
  projectId: string;
  workId: string;
}) {
  const { t: uiText } = useI18n();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [kind, setKind] = useState("image.document");
  const [candidate, setCandidate] = useState("");
  const cache = useQueryClient();
  const path = `/projects/${projectId}/works/${workId}/engineering`;
  const create = useMutation({
    mutationFn: async () => {
      if (!name.trim()) throw new Error(uiText("works:pleaseFillInTheDocumentName"));
      const head = await api.get<{ revision: number }>(path);
      const canvas = {
        width: 1280,
        height: 720,
        color_space: "srgb",
        alpha: "opaque",
      };
      const payload =
        kind === "audio.document"
          ? { sample_rate: 48000, channels: 2, tracks: [] }
          : kind === "composition.document"
            ? {
                canvas,
                layers: [],
                duration: { numerator: 5, denominator: 1 },
                frame_rate: { numerator: 24, denominator: 1 },
              }
            : { canvas, layers: [] };
      return api.post<{ id: string }>(`${path}/changes`, {
        request_key: crypto.randomUUID(),
        base_revision: head.revision,
        commands: [
          {
            operation: "document.put",
            document_id: crypto.randomUUID(),
            expected_revision: 0,
            kind,
            schema_version: 1,
            title: name.trim(),
            inputs: {},
            payload,
          },
        ],
      });
    },
    onSuccess: (result) => {
      setCandidate(result.id);
      setOpen(false);
      setName("");
      void cache.invalidateQueries();
    },
  });
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2>{uiText("interface:engineeringDocumentation")}</h2>
        <Button variant="outline" aria-expanded={open} onClick={() => setOpen(!open)}>{uiText("works:createNewProjectDocument")}</Button>
      </div>
      {open && (
        <form
          className="flex flex-wrap items-end gap-3 rounded-xl border p-4"
          onSubmit={(event) => {
            event.preventDefault();
            create.mutate();
          }}
        >
          <label className="space-y-1 text-sm">
            <span>{uiText("works:documentName")}</span>
            <input
              aria-label={uiText("works:documentName")}
              value={name}
              onChange={(event) => setName(event.target.value)}
              maxLength={255}
              className="block rounded-lg border bg-transparent px-3 py-2"
              placeholder={uiText("works:forExampleOpeningSequenceComposite")}
              required
            />
          </label>
          <SelectField
            label={uiText("works:documentType")}
            value={kind}
            onChange={setKind}
            options={[
              { value: "image.document", label: uiText("works:imageCanvas") },
              { value: "audio.document", label: uiText("works:audioEngineering") },
              { value: "composition.document", label: uiText("works:dynamicComposition") },
            ]}
          />
          <Button type="submit" disabled={create.isPending || !name.trim()}>
            {create.isPending ? uiText("works:creating") : uiText("works:createDocumentCandidates")}
          </Button>
          <p className="w-full text-xs text-muted-foreground">{uiText("works:createABlankEditableStructureWhichWillLaterBeUsed")}</p>
        </form>
      )}
      {create.error && (
        <p role="alert" className="text-sm text-danger">
          {create.error.message}
        </p>
      )}
      {candidate && (
        <DocumentChangeReview
          key={candidate}
          projectId={projectId}
          workId={workId}
          changeId={candidate}
        />
      )}
    </div>
  );
}
