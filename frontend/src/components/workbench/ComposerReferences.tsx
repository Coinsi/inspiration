import { useI18n } from "@/lib/i18n";

import { SearchField } from "@/components/ui/search-field";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, blobUrl } from "@/lib/api";
import { MediaImage } from "@/components/MediaImage";
import { Button } from "@/components/ui/button";
import { FileAudio } from "lucide-react";
import type { ReferenceSource } from "./referenceInput";
import { referencePickState, type ReferenceSelection } from "./referenceProblem";
import "./attachments-ux.css";
export type ComposerReference = {
  id: string;
  source_type?: ReferenceSource;
  blob_hash: string;
  title: string;
  role: "reference" | "first_frame" | "last_frame";
  kind?: "image" | "video" | "audio";
  duration_ms?: number | null;
  size_bytes?: number;
  width?: number | null;
  height?: number | null;
  thumbnail_hash?: string | null;
};

export function ReferencePreview({ projectId, item, priority }: { projectId: string; item: ComposerReference; priority?: boolean }) {
  useI18n();
  if (item.kind === "audio") return <div className="composer-reference-video flex items-center justify-center"><FileAudio size={32} /></div>;
  return <MediaImage src={blobUrl(projectId, item.thumbnail_hash || item.blob_hash, "thumbnail")} alt={item.title} priority={priority} />;
}
export function ComposerReferences({
  projectId,
  selected,
  pick,
  includeVideos = false,
  includeAudio = false,
  maxSelected = 8,
  selection,
}: {
  projectId: string;
  selected: ComposerReference[];
  pick: (item: ComposerReference) => void;
  includeVideos?: boolean;
  includeAudio?: boolean;
  maxSelected?: number;
  selection?: ReferenceSelection;
}) {
  const { t: uiText } = useI18n();
  const [query, setQuery] = useState(""),
    [offset, setOffset] = useState(0);
  const images = useQuery({
    queryKey: ["workbench-references", projectId, query, offset, includeVideos, includeAudio],
    queryFn: () =>
      api.get<{ items: Omit<ComposerReference, "role">[]; has_more: boolean }>(
        `/projects/${projectId}/workbench/references?offset=${offset}&query=${encodeURIComponent(query)}&media_type=${includeAudio ? "any" : includeVideos ? "all" : "image"}`,
      ),
  });
  return (
    <div className="composer-reference-picker">
      <p>{uiText("workbench:pleaseChooseFromTheGeneratedResultsOfTheProject")}{!selection && uiText("workbench:upToMaxselectedItems", { maxSelected })}{!selection && (includeAudio ? uiText("workbench:youCanChooseImagesVideosAndAudio") : includeVideos ? uiText("workbench:youCanMixAndMatchImagesWithVideos") : uiText("workbench:selectAnImage"))}{uiText("workbench:theReferenceWillBeSavedAlongWithThisCreation")}</p>
      <SearchField
        className="w-full"
        label={uiText("workbench:searchForReferenceMaterials")}
        placeholder={uiText("workbench:searchForMaterialNamesDescriptionsOrKeywords")}
        value={query}
        onValueChange={(value) => {
          setQuery(value);
          setOffset(0);
        }}
      />
      {images.error ? (
        <p role="alert">
          {images.error.message}
          <Button onClick={() => void images.refetch()}>{uiText("workbench:refresh")}</Button>
        </p>
      ) : images.isPending ? (
        <p role="status">{uiText("workbench:readingMaterials")}</p>
      ) : (
        <div className="composer-reference-grid">
          {images.data.items.map((item, index) => {
            const isSelected = selected.some(r => r.id === item.id && (r.source_type || "generation") === (item.source_type || "generation"));
            const candidate = { ...item, role: "reference" as const };
            const state = selection ? referencePickState(selection, candidate) : { role: candidate.role, problem: "" };
            const problem = isSelected ? "" : state.problem || (selected.length >= maxSelected ? uiText("workbench:youHaveReachedTheSelectionLimitRemoveAnItemTo") : "");
            return (
            <button
              type="button"
              key={`${item.source_type || "generation"}:${item.id}`}
              aria-label={uiText("workbench:referenceTitle", { title: item.title })}
              aria-pressed={isSelected}
              disabled={!!problem}
              title={problem || (isSelected ? uiText("workbench:selectedClickToRemove") : undefined)}
              onClick={() => pick({ ...item, role: state.role })}
            >
              <ReferencePreview projectId={projectId} item={candidate} priority={index === 0} />
              <span>{item.kind === "video" ? uiText("workbench:video") : item.kind === "audio" ? uiText("workbench:audio") : uiText("workbench:image")}{item.title}</span>
              {problem && <small className="reference-selection-reason">{problem}</small>}
              {isSelected && <small className="reference-selection-status">{uiText("workbench:selectedClickToRemoveComposerreferences")}</small>}
              {!problem && !isSelected && state.role !== "reference" && <small className="reference-selection-status">{uiText("workbench:willBeUsedAs")}{state.role === "first_frame" ? uiText("workbench:firstFrame") : uiText("workbench:lastFrame")}</small>}
            </button>
            );
          })}
        </div>
      )}
      {images.data?.items.length === 0 && (
        <p>{uiText("workbench:noMatchingMaterialFoundYouCanUploadTheMaterial")}</p>
      )}
      <div className="flex gap-2 mt-4">
        <Button
          variant="outline"
          disabled={!offset}
          onClick={() => setOffset((n) => Math.max(0, n - 24))}
        >{uiText("common:previous")}</Button>
        <Button
          variant="outline"
          disabled={!images.data?.has_more}
          onClick={() => setOffset((n) => n + 24)}
        >{uiText("common:next")}</Button>
      </div>
    </div>
  );
}
