import { useI18n } from "@/lib/i18n";
import { currentLanguage } from "@/lib/localization";
import { Input } from "@/components/ui/input";
import { StudioSelect } from "@/components/ui/studio-select";
import { SearchField } from "@/components/ui/search-field";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, blobUrl } from "@/lib/api";
import {
  mediaTime,
  mediaTypeName,
  type MediaVersion,
  type MediaType,
} from "@/lib/library";
import { MediaImage } from "@/components/MediaImage";
import { LibraryMediaPreview } from "@/components/LibraryMediaPreview";
import { AudioLines } from "lucide-react";
import { Button } from "@/components/ui/button";

type Version = MediaVersion & { name: string };
export function ShotVideoPicker({
  projectId,
  shotId,
}: {
  projectId: string;
  shotId: string;
}) {
  const { t: uiText } = useI18n();
  const [query, setQuery] = useState(""),
    [mediaType, setMediaType] = useState<MediaType | "all">("all"),
    [offset, setOffset] = useState(0),
    [selected, setSelected] = useState<Version | null>(null);
  const [start, setStart] = useState("0"),
    [end, setEnd] = useState(""),
    [purpose, setPurpose] = useState("visual_reference");
  const qc = useQueryClient(),
    base = `/projects/${projectId}/library`;
  const catalog = useQuery({
    queryKey: [
      "library-version-catalog",
      projectId,
      "shot-picker",
      query,
      offset,
      mediaType,
    ],
    queryFn: () =>
      api.get<{ items: Version[]; total: number }>(
        `${base}/version-catalog?query=${encodeURIComponent(query)}&offset=${offset}&limit=12${mediaType === "all" ? "" : `&media_type=${mediaType}`}`,
      ),
  });
  const startMs = Math.round(Number(start) * 1000),
    endMs = Math.round(Number(end) * 1000);
  const valid =
    !!selected &&
    (selected.media_type === "image" ||
      (start !== "" &&
        end !== "" &&
        Number.isFinite(startMs) &&
        Number.isFinite(endMs) &&
        startMs >= 0 &&
        endMs - startMs >= 100 &&
        endMs <= (selected.duration_ms ?? 0)));
  const save = useMutation({
    mutationFn: () =>
      api.post(`${base}/usages`, {
        version_id: selected!.id,
        shot_id: shotId,
        start_ms: selected?.media_type === "image" ? null : startMs,
        end_ms: selected?.media_type === "image" ? null : endMs,
        purpose,
        note: "",
      }),
    onSuccess: async () => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["media-usages", projectId, shotId] }),
        qc.invalidateQueries({ queryKey: ["scene-shots", projectId] }),
        qc.invalidateQueries({ queryKey: ["library-item", projectId] }),
        qc.invalidateQueries({ queryKey: ["materials", projectId] }),
      ]);
      setSelected(null);
    },
  });
  return (
    <section className="mb-6 border-b pb-5">
      {!selected ? (
        <>
          <div className="reference-tools">
            <SearchField
              className="flex-1"

              label={uiText("production:searchForReferenceMaterials")}
              placeholder={uiText("production:searchForImagesAudioOrVideos")}
              value={query}
              onValueChange={(value) => {
                setQuery(value);
                setOffset(0);
              }}
            />
            <StudioSelect
              aria-label={uiText("production:referenceMaterialType")}
              value={mediaType}
              onValueChange={(selectedValue) => {
                setMediaType(selectedValue as MediaType | "all");
                setOffset(0);
              }}
            >
              <option value="all">{uiText("production:allTypes")}</option>
              <option value="video">{uiText("gen.video")}</option>
              <option value="image">{uiText("common:image")}</option>
              <option value="audio">{uiText("common:audio")}</option>
            </StudioSelect>
          </div>
          {catalog.isPending ? (
            <p role="status">{uiText("production:readingMaterials")}</p>
          ) : catalog.isError ? (
            <p role="alert">{uiText("production:materialLoadingFailed")}{" "}
              <Button onClick={() => void catalog.refetch()}>{uiText("common:retry")}</Button>
            </p>
          ) : (
            <>
              <div className="reference-catalog">
                {catalog.data.items.map((v) => (
                  <button
                    key={v.id}
                    className="reference-card"
                    aria-label={uiText("production:chooseTheValueNameVersionOrdinal", { value: mediaTypeName(v.media_type, currentLanguage()), name: v.name, ordinal: v.ordinal })}
                    onClick={() => {
                      save.reset();
                      setSelected(v);
                      setStart("0");
                      setEnd(String(Math.min(v.duration_ms ?? 0, 5000) / 1000));
                    }}
                  >
                    <div>
                      {v.media_type === "audio" ? (
                        <span className="flex aspect-video items-center justify-center bg-elevated text-muted-foreground">
                          <AudioLines size={32} />
                        </span>
                      ) : (
                        <MediaImage
                          src={
                            v.poster_hash
                              ? blobUrl(projectId, v.poster_hash, "thumbnail")
                              : null
                          }
                          alt={v.name}
                        />
                      )}
                    </div>
                    <strong>{v.name}</strong>
                    <small>{uiText("production:versionOrdinal", { ordinal: v.ordinal })}{v.media_type === "image"
                        ? uiText("production:wholeImage")
                        : mediaTime(v.duration_ms ?? 0)}
                    </small>
                  </button>
                ))}
              </div>
              {!catalog.data.total && (
                <p className="py-7 text-center text-sm text-muted-foreground">
                  {query
                    ? uiText("production:noMatchingMedia")
                    : uiText("production:noMaterialsAvailableYetPleaseImportThemFromThe")}
                </p>
              )}
              {catalog.data.total > 12 && (
                <div className="flex justify-end gap-2 mt-3">
                  <Button
                    variant="ghost"
                    disabled={!offset}
                    onClick={() => setOffset(offset - 12)}
                  >{uiText("common:previous")}</Button>
                  <Button
                    variant="ghost"
                    disabled={offset + 12 >= catalog.data.total}
                    onClick={() => setOffset(offset + 12)}
                  >{uiText("common:next")}</Button>
                </div>
              )}
            </>
          )}
        </>
      ) : (
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <strong>{uiText("production:nameVersionOrdinal", { name: selected.name, ordinal: selected.ordinal })}</strong>
            <Button
              variant="ghost"
              disabled={save.isPending}
              onClick={() => setSelected(null)}
            >{uiText("production:reSelectMaterials")}</Button>
          </div>
          <div className="max-w-xl mx-auto">
            {selected.proxy_hash && (
              <LibraryMediaPreview
                key={selected.id}
                mediaType={selected.media_type}
                src={blobUrl(projectId, selected.proxy_hash)}
                start={valid ? startMs : 0}
                end={valid ? endMs : (selected.duration_ms ?? 0)}
                label={selected.name}
              />
            )}
          </div>
          <fieldset disabled={save.isPending} className="reference-tools">
            {selected.media_type !== "image" && (
              <>
                <label className="text-sm">{uiText("production:timeLeftSeconds")}<Input unstyled
                    aria-label={uiText("production:referenceStartSecond")}
                    type="number"
                    min="0"
                    step="0.1"
                    value={start}
                    onChange={(e) => setStart(e.target.value)}
                    className="block w-32 mt-1"
                  />
                </label>
                <label className="text-sm">{uiText("production:endPointSeconds")}<Input unstyled
                    aria-label={uiText("production:referenceEndSecond")}
                    type="number"
                    min="0"
                    step="0.1"
                    value={end}
                    onChange={(e) => setEnd(e.target.value)}
                    className="block w-32 mt-1"
                  />
                </label>
              </>
            )}
            <label className="text-sm">{uiText("production:purpose")}<StudioSelect
                aria-label={uiText("production:useForFragmentReferencePurposes")}
                className="block mt-1"
                value={purpose}
                onValueChange={(selectedValue) => setPurpose(selectedValue)}
              >
                <option value="visual_reference">{uiText("production:creativeReference")}</option>
                <option value="editing_source">{uiText("production:editingSource")}</option>
              </StudioSelect>
            </label>
          </fieldset>
          {!valid && (
            <p className="text-sm text-danger">{uiText("production:pleaseSelectAClipOfAtLeast01Seconds")}</p>
          )}
          <Button
            disabled={!valid || save.isPending}
            onClick={() => save.mutate()}
          >
            {save.isPending ? uiText("production:addingShotvideopicker") : uiText("production:addToCurrentShot")}
          </Button>
        </div>
      )}
      {save.error && (
        <p role="alert" className="text-sm text-danger mt-3">
          {save.error.message}
        </p>
      )}
      {save.isSuccess && (
        <p role="status" className="text-sm text-primary mt-3">{uiText("production:theMaterialHasBeenAddedToTheCurrentShot")}</p>
      )}
    </section>
  );
}
